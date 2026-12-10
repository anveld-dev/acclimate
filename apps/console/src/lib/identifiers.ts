const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORKSPACE_ID_PATTERN = /^[a-zA-Z0-9_.-]{1,128}$/;
const SCOPE_IDENTIFIER_PATTERN = /^[^\x00-\x20\x7f/]{1,200}$/;
const CHANNEL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

export function isWorkspaceId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value !== '.' &&
    value !== '..' &&
    WORKSPACE_ID_PATTERN.test(value)
  );
}

export function isScopeIdentifier(value: unknown): value is string {
  return typeof value === 'string' && SCOPE_IDENTIFIER_PATTERN.test(value);
}

export function isChannelName(value: unknown): value is string {
  return typeof value === 'string' && CHANNEL_NAME_PATTERN.test(value);
}
