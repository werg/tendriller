import type { LogApplicationSession, RemoteLogApplication } from '@chronolog/peer-session/log-service';
export declare const DIAGNOSTIC_PROTOCOL:'tendriller.diagnostics.v1';
export interface TransportCauseSummary {
  readonly codes:readonly string[];readonly truncated:boolean;
}
/** Bounded known transport codes only; contains no messages or private network details. */
export declare function transportCauseSummary(error:unknown):TransportCauseSummary|undefined;
export interface DiagnosticFinding {
  readonly code:string;readonly severity:'info'|'warning'|'error';readonly scope:Readonly<Record<string,string>>;
  readonly state:Readonly<Record<string,string|number|boolean>>;readonly retrySafe:boolean;readonly nextAction:string;
  readonly transportCauses?:TransportCauseSummary;
  /** Capabilities the attachment lacks for the denied action, when the caller knew its grant (`error.missingCapabilities`). */
  readonly missingCapabilities?:readonly string[];
}
export interface DiagnosticEndpoint {
  readonly ownerInstanceId?:string;readonly endpointId?:string;readonly endpointIncarnation?:string;readonly state?:string;
  readonly identity:Readonly<Record<string,string>>;readonly context:Readonly<Record<string,string>>;readonly capabilities:readonly string[]|null;
}
export interface DiagnosticReport {
  readonly protocol:typeof DIAGNOSTIC_PROTOCOL;readonly assessment:'ready'|'attention-required'|'unavailable';
  readonly identity:{readonly mode:string;readonly applicationId:string|null;readonly publicKey:string|null;readonly endpoint:DiagnosticEndpoint|null};
  readonly scope:Readonly<Record<string,string>>;readonly status:Readonly<Record<string,string|number|boolean>>;
  readonly definition:{readonly id?:string;readonly version?:string;readonly commands:readonly string[];readonly queries:readonly string[]}|null;
  readonly capabilities:readonly string[]|null;readonly endpoints?:readonly (DiagnosticEndpoint|null)[];readonly findings:readonly DiagnosticFinding[];
}
export declare function diagnosticFinding(error:unknown,options?:{scope?:Record<string,unknown>;state?:Record<string,unknown>;severity?:'info'|'warning'|'error'}):DiagnosticFinding;
/**
 * A page session's status explained as findings with next actions (`KEYS_UNAVAILABLE`, `LOG_DIVERGED`,
 * `HOST_LOG_MISSING`, `SYNC_FAILED`, `HISTORY_UNKNOWN`, `OWNER_UNREACHABLE`). Makes no host call.
 */
export declare function diagnosePageSession(session:LogApplicationSession|RemoteLogApplication,options?:{mode?:'attach'|'own'|'independent';signal?:AbortSignal}):Promise<DiagnosticReport>;
