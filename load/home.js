// k6 load test for the `home` query: the viewer app's landing page (rails, posters sized for the
// device, entitlement per title). Run it with ./load/run.sh home; see load/README.md.
import http from 'k6/http';
import { check } from 'k6';

const BFF_URL = __ENV.BFF_URL || 'http://localhost:4000';
const VUS = Number(__ENV.VUS || 50);
const DURATION = __ENV.DURATION || '60s';

export const options = {
  scenarios: {
    home: {
      executor: 'ramping-vus',
      stages: [
        { duration: '10s', target: VUS }, // ramp up
        { duration: DURATION, target: VUS }, // steady load: the numbers that matter
        { duration: '5s', target: 0 },
      ],
      gracefulRampDown: '5s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    'http_req_duration{expected_response:true}': ['p(95)<500'],
    checks: ['rate>0.99'],
  },
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const HOME = `query Home($device: DeviceType!) {
  home(device: $device) {
    slug
    name
    items(first: 20) {
      totalCount
      edges { node { id slug name poster(device: $device) { url width height } entitlement { entitled reason } } }
    }
  }
}`;

/** The viewer's access token, fetched by load/run.sh (see there for why). */
export function setup() {
  if (!__ENV.TOKEN) throw new Error('TOKEN is not set: run this script with load/run.sh');
  return { token: __ENV.TOKEN };
}

export default function (data) {
  const res = http.post(
    BFF_URL + '/graphql',
    JSON.stringify({ query: HOME, variables: { device: 'WEB' } }),
    {
      headers: { 'content-type': 'application/json', authorization: `Bearer ${data.token}` },
      tags: { name: 'home' },
    },
  );
  check(res, {
    'status 200': (r) => r.status === 200,
    'no GraphQL errors': (r) => r.json('errors') === undefined,
    'has rails': (r) => (r.json('data.home') || []).length > 0,
  });
}
