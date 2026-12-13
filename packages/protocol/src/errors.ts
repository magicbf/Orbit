export type ErrorCode =
  | 'invalid_request'
  | 'invalid_credentials'
  | 'invalid_pow'
  | 'username_unavailable'
  | 'version_conflict'
  | 'stale_device_list'
  | 'duplicate_prekey'
  | 'too_many_devices'
  | 'unknown_device'
  | 'bad_signature'
  | 'too_large'
  | 'rate_limited'
  | 'not_found'
  | 'queue_full'
  | 'busy'
  | 'forbidden'
  | 'bad_delivery_token'
  | 'internal';

export const ERROR_STATUS: Record<ErrorCode, number> = {
  invalid_request: 400,
  invalid_credentials: 401,
  invalid_pow: 400,
  username_unavailable: 409,
  version_conflict: 409,
  stale_device_list: 409,
  duplicate_prekey: 409,
  too_many_devices: 409,
  unknown_device: 422,
  bad_signature: 422,
  too_large: 413,
  rate_limited: 429,
  not_found: 404,
  queue_full: 429,
  busy: 503,
  forbidden: 403,
  bad_delivery_token: 401,
  internal: 500,
};
