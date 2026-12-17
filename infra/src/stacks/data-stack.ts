import { Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';
import { names } from '../config';

export interface DataStackProps extends StackProps {
  vpc: ec2.IVpc;
  appSecurityGroup: ec2.ISecurityGroup;
  /** Origin allowed to PUT uploads straight to S3 (the ops app, pre-signed URLs). */
  opsOrigin: string;
}

/** A random value kept in Secrets Manager: letters and digits only, safe inside URLs. */
function generatedSecret(scope: Construct, id: string, description: string, length = 40) {
  return new secretsmanager.Secret(scope, id, {
    description,
    generateSecretString: { passwordLength: length, excludePunctuation: true },
    removalPolicy: RemovalPolicy.DESTROY,
  });
}

/**
 * Everything that holds state: Postgres with pgvector (catalog and AI databases), the
 * two DynamoDB tables, the Redis-compatible cache, the S3 buckets and the secrets.
 *
 * Sized and configured for a demo that is torn down with `cdk destroy`: single-AZ,
 * smallest Graviton instances, DESTROY removal policies. ADR 0011 lists what to change
 * for production (Multi-AZ, deletion protection, retained data).
 */
export class DataStack extends Stack {
  readonly database: rds.DatabaseInstance;
  readonly databaseSecret: secretsmanager.ISecret;
  readonly catalogDbPassword: secretsmanager.Secret;
  readonly aiDbPassword: secretsmanager.Secret;
  readonly internalTokenSecret: secretsmanager.Secret;
  readonly authSecret: secretsmanager.Secret;
  readonly camundaPassword: secretsmanager.Secret;
  readonly entitlementTable: dynamodb.Table;
  readonly playbackTable: dynamodb.Table;
  readonly uploadsBucket: s3.Bucket;
  readonly mediaBucket: s3.Bucket;
  /** rediss://host:port (TLS) */
  readonly redisUrl: string;
  /** Postgres's and Valkey's security groups: the optional EKS cluster is allowed in too. */
  readonly databaseSecurityGroup: ec2.SecurityGroup;
  readonly cacheSecurityGroup: ec2.SecurityGroup;
  /** Camunda's state: Zeebe's log (`data`) and the H2 database (`camunda-data`). */
  readonly camundaFileSystem: efs.FileSystem;
  readonly camundaAccessPoints: { data: efs.AccessPoint; h2: efs.AccessPoint };

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);
    const isolated = { subnetType: ec2.SubnetType.PRIVATE_ISOLATED };

    // --- Postgres 16 + pgvector (same major version as docker-compose) ---------------
    const dbSecurityGroup = new ec2.SecurityGroup(this, 'DatabaseSecurityGroup', {
      vpc: props.vpc,
      description: 'Postgres: app tasks only',
      allowAllOutbound: false,
    });
    dbSecurityGroup.addIngressRule(props.appSecurityGroup, ec2.Port.tcp(5432), 'App tasks');
    this.databaseSecurityGroup = dbSecurityGroup;

    this.database = new rds.DatabaseInstance(this, 'Postgres', {
      engine: rds.DatabaseInstanceEngine.postgres({
        version: rds.PostgresEngineVersion.VER_16_13,
      }),
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
      vpc: props.vpc,
      vpcSubnets: isolated,
      securityGroups: [dbSecurityGroup],
      // The master user only runs the migrate task; each service has its own role.
      credentials: rds.Credentials.fromGeneratedSecret('streampilot_admin'),
      databaseName: 'postgres',
      allocatedStorage: 20,
      maxAllocatedStorage: 50,
      storageType: rds.StorageType.GP3,
      storageEncrypted: true,
      multiAz: false,
      backupRetention: Duration.days(1),
      deletionProtection: false,
      removalPolicy: RemovalPolicy.DESTROY,
      cloudwatchLogsExports: ['postgresql'],
    });
    if (!this.database.secret) throw new Error('RDS did not create a master secret');
    this.databaseSecret = this.database.secret;

    this.catalogDbPassword = generatedSecret(this, 'CatalogDbPassword', 'Postgres catalog_svc');
    this.aiDbPassword = generatedSecret(this, 'AiDbPassword', 'Postgres ai_svc');
    this.internalTokenSecret = generatedSecret(
      this,
      'InternalTokenSecret',
      'HMAC key of the BFF-signed internal service token',
      48,
    );
    this.authSecret = generatedSecret(this, 'AuthSecret', 'Auth.js session encryption', 48);
    this.camundaPassword = generatedSecret(this, 'CamundaPassword', 'Camunda REST basic auth');

    // --- DynamoDB: the same keys as the LocalStack bootstrap -------------------------
    this.entitlementTable = new dynamodb.Table(this, 'EntitlementTable', {
      tableName: names.entitlementTable,
      partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      // Playback sessions expire on their own.
      timeToLiveAttribute: 'ttl',
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: RemovalPolicy.DESTROY,
    });
    this.entitlementTable.addGlobalSecondaryIndex({
      indexName: 'GSI1',
      partitionKey: { name: 'GSI1PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'GSI1SK', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    this.playbackTable = new dynamodb.Table(this, 'PlaybackTable', {
      tableName: names.playbackTable,
      partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // --- Valkey (Redis-compatible, ~20% cheaper than Redis OSS on ElastiCache) --------
    const cacheSecurityGroup = new ec2.SecurityGroup(this, 'CacheSecurityGroup', {
      vpc: props.vpc,
      description: 'Valkey: app tasks only',
      allowAllOutbound: false,
    });
    this.cacheSecurityGroup = cacheSecurityGroup;
    cacheSecurityGroup.addIngressRule(props.appSecurityGroup, ec2.Port.tcp(6379), 'App tasks');
    const cacheSubnets = new elasticache.CfnSubnetGroup(this, 'CacheSubnets', {
      description: 'StreamPilot cache',
      subnetIds: props.vpc.selectSubnets(isolated).subnetIds,
    });
    const cache = new elasticache.CfnReplicationGroup(this, 'Cache', {
      replicationGroupDescription: 'StreamPilot BFF response cache and AI semantic cache',
      engine: 'valkey',
      engineVersion: '8.0',
      cacheNodeType: 'cache.t4g.micro',
      numCacheClusters: 1,
      automaticFailoverEnabled: false,
      transitEncryptionEnabled: true,
      atRestEncryptionEnabled: true,
      cacheSubnetGroupName: cacheSubnets.ref,
      securityGroupIds: [cacheSecurityGroup.securityGroupId],
    });
    this.redisUrl = `rediss://${cache.attrPrimaryEndPointAddress}:${cache.attrPrimaryEndPointPort}`;

    // --- S3 ---------------------------------------------------------------------------
    const bucketDefaults: s3.BucketProps = {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    };
    this.uploadsBucket = new s3.Bucket(this, 'UploadsBucket', {
      ...bucketDefaults,
      // The ops app PUTs files straight to S3 with a pre-signed URL.
      cors: [
        {
          allowedOrigins: [props.opsOrigin],
          allowedMethods: [s3.HttpMethods.PUT],
          allowedHeaders: ['*'],
          exposedHeaders: ['ETag'],
          maxAge: 3000,
        },
      ],
      lifecycleRules: [{ abortIncompleteMultipartUploadAfter: Duration.days(1) }],
    });
    this.mediaBucket = new s3.Bucket(this, 'MediaBucket', bucketDefaults);

    // --- EFS for the single Camunda task (lightweight mode, ADR 0011) -----------------
    this.camundaFileSystem = new efs.FileSystem(this, 'CamundaFileSystem', {
      vpc: props.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroup: new ec2.SecurityGroup(this, 'CamundaFileSystemSecurityGroup', {
        vpc: props.vpc,
        description: 'Camunda EFS: app tasks only',
        allowAllOutbound: false,
      }),
      encrypted: true,
      performanceMode: efs.PerformanceMode.GENERAL_PURPOSE,
      throughputMode: efs.ThroughputMode.ELASTIC,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    this.camundaFileSystem.connections.allowDefaultPortFrom(props.appSecurityGroup, 'App tasks');
    // The camunda image runs as uid 1001; the access points create the folders as that
    // user (what the camunda-data-init container does in docker-compose).
    const accessPoint = (id: string, path: string) =>
      this.camundaFileSystem.addAccessPoint(id, {
        path,
        posixUser: { uid: '1001', gid: '1001' },
        createAcl: { ownerUid: '1001', ownerGid: '1001', permissions: '775' },
      });
    this.camundaAccessPoints = {
      data: accessPoint('CamundaData', '/camunda/data'),
      h2: accessPoint('CamundaH2', '/camunda/camunda-data'),
    };
  }
}
