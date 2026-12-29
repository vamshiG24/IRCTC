import http from 'k6/http';
import { check } from 'k6';

export const options = {
  scenarios: {
    capacity: {
      executor: 'constant-arrival-rate',
      rate: Number(__ENV.RPS || 50),
      timeUnit: '1s',
      duration: '60s',
      preAllocatedVUs: 300,
      maxVUs: 300,
    },
  },
  thresholds: {
    http_req_duration: ['p(95)<200'],
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
    dropped_iterations: ['count==0'],
  },
};

// One virtual user's request, repeated by k6 for the whole test.
export default function () {
  const res = http.get('http://localhost:3000/api/v1/search/locations?q=Delhi');
  check(res, {
    'status 200': (r) => r.status === 200,
    'has suggestions': (r) => {
      try {
        return r.json().data.length > 0;
      } catch {
        return false;
      }
    },
  });
}
