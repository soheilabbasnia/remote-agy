export interface WorkerEnv {
  CONTROL_PLANE: DurableObjectNamespace;
  ASSETS?: Fetcher;
  ENCRYPTION_KEY?: string;
  ADMIN_PASSWORD?: string;
  GITHUB_CLIENT_ID?: string;
  CF_OAUTH_CLIENT_ID?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  DEV_AUTH_BYPASS?: string;
  ALLOWED_ORIGIN?: string;
}
