// Foxy Agent — auth public API.
export { generatePkce, randomState } from "./pkce";
export type { Pkce } from "./pkce";
export { LoopbackReceiver } from "./loopback";
export type { LoopbackResult } from "./loopback";
export {
  MsGraphAuth,
  createAccessTokenProvider,
  signIn,
  accountFromIdToken,
  MSGRAPH_CONNECTOR,
} from "./msgraph";
export type {
  MsGraphAuthConfig,
  AuthFetch,
  AuthFetchResponse,
  ExchangeResult,
  SignInOptions,
} from "./msgraph";
