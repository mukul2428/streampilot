import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  SecretValue,
  Stack,
  type StackProps,
} from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';
import type { StreamPilotConfig } from '../config';

export interface AuthStackProps extends StackProps {
  config: StreamPilotConfig;
  webUrl: string;
  opsUrl: string;
}

/** The roles the services understand; Cognito puts them in the `cognito:groups` claim. */
export const ROLE_GROUPS = ['viewer', 'editor', 'admin'] as const;

/** Where MCP Inspector listens for the OAuth redirect (it runs on the developer's machine). */
const MCP_INSPECTOR_CALLBACKS = [
  'http://localhost:6274/oauth/callback',
  'http://localhost:6274/oauth/callback/debug',
];

/**
 * Cognito replaces Keycloak on AWS, by configuration only: the apps and services read
 * the issuer URL and client ids from the environment, the auth package reads
 * `cognito:groups`, and the apps find Cognito's endpoints by OIDC discovery.
 *
 * Users sign up by invitation only (an admin creates them); see the README for
 * creating the demo users and adding them to groups.
 */
export class AuthStack extends Stack {
  readonly userPool: cognito.UserPool;
  /** OIDC issuer: https://cognito-idp.<region>.amazonaws.com/<pool id> */
  readonly issuerUrl: string;
  readonly webClient: cognito.UserPoolClient;
  readonly opsClient: cognito.UserPoolClient;
  readonly mcpClient: cognito.UserPoolClient;
  readonly webClientSecret: secretsmanager.Secret;
  readonly opsClientSecret: secretsmanager.Secret;

  constructor(scope: Construct, id: string, props: AuthStackProps) {
    super(scope, id, props);

    this.userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: 'streampilot',
      selfSignUpEnabled: false,
      signInAliases: { username: true, email: true },
      standardAttributes: { email: { required: true, mutable: true } },
      passwordPolicy: { minLength: 12, requireSymbols: false },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    this.issuerUrl = this.userPool.userPoolProviderUrl;

    ROLE_GROUPS.forEach((group, index) => {
      new cognito.CfnUserPoolGroup(this, `Group-${group}`, {
        userPoolId: this.userPool.userPoolId,
        groupName: group,
        // Lower is stronger when a user is in several groups (Cognito's own ordering).
        precedence: ROLE_GROUPS.length - index,
      });
    });

    // Hosted sign-in pages and the /oauth2/token and /logout endpoints.
    this.userPool.addDomain('Domain', {
      cognitoDomain: { domainPrefix: `streampilot-${this.account}` },
      managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
    });

    const providers = [cognito.UserPoolClientIdentityProvider.COGNITO];
    if (props.config.google) {
      const google = new cognito.UserPoolIdentityProviderGoogle(this, 'Google', {
        userPool: this.userPool,
        clientId: props.config.google.clientId,
        clientSecretValue: SecretValue.secretsManager(props.config.google.clientSecretArn),
        scopes: ['openid', 'email', 'profile'],
        attributeMapping: {
          email: cognito.ProviderAttribute.GOOGLE_EMAIL,
          fullname: cognito.ProviderAttribute.GOOGLE_NAME,
        },
      });
      providers.push(cognito.UserPoolClientIdentityProvider.GOOGLE);
      this.userPool.registerIdentityProvider(google);
    }

    this.webClient = this.appClient('WebClient', props.webUrl, providers);
    this.opsClient = this.appClient('OpsClient', props.opsUrl, providers);

    // MCP clients (MCP Inspector, desktop assistants) are public: Authorization Code + PKCE.
    this.mcpClient = this.userPool.addClient('McpClient', {
      userPoolClientName: 'mcp',
      generateSecret: false,
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        callbackUrls: MCP_INSPECTOR_CALLBACKS,
      },
      supportedIdentityProviders: providers,
      accessTokenValidity: Duration.minutes(15),
      refreshTokenValidity: Duration.days(1),
    });

    // ECS reads secrets from Secrets Manager; copy the generated client secrets there.
    this.webClientSecret = new secretsmanager.Secret(this, 'WebClientSecret', {
      description: 'Cognito client secret of the web app',
      secretStringValue: this.webClient.userPoolClientSecret,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    this.opsClientSecret = new secretsmanager.Secret(this, 'OpsClientSecret', {
      description: 'Cognito client secret of the ops app',
      secretStringValue: this.opsClient.userPoolClientSecret,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // For creating users (docs/aws-deployment.md) and configuring MCP clients.
    new CfnOutput(this, 'UserPoolId', { value: this.userPool.userPoolId });
    new CfnOutput(this, 'IssuerUrl', { value: this.issuerUrl });
    new CfnOutput(this, 'McpClientId', { value: this.mcpClient.userPoolClientId });
  }

  /**
   * A confidential client for a Next.js app (Auth.js: Authorization Code + PKCE).
   * Auth.js keeps the provider id `keycloak`, hence the callback path.
   */
  private appClient(
    id: string,
    appUrl: string,
    providers: cognito.UserPoolClientIdentityProvider[],
  ): cognito.UserPoolClient {
    return this.userPool.addClient(id, {
      userPoolClientName: id.replace('Client', '').toLowerCase(),
      generateSecret: true,
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        callbackUrls: [`${appUrl}/api/auth/callback/keycloak`],
        logoutUrls: [`${appUrl}/signin`],
      },
      supportedIdentityProviders: providers,
      preventUserExistenceErrors: true,
      // Short access tokens; the apps refresh them server-side.
      accessTokenValidity: Duration.minutes(15),
      idTokenValidity: Duration.minutes(15),
      refreshTokenValidity: Duration.days(1),
    });
  }
}
