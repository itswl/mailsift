/**
 * The running release, as the image was built with it (MAILSIFT_VERSION, the
 * release tag), so /healthz and the MCP server name the release actually
 * running; "dev" for a build from a checkout.
 */import { envTextOpt } from './env.js';
export const APP_VERSION = envTextOpt('MAILSIFT_VERSION')?.replace(/^v/, '') || 'dev';
