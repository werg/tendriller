export interface HomeSetup {
  readonly format: 'tendriller-home-setup/v1';
  readonly kind: 'personal' | 'organization';
  readonly scope: string;
  /** Classical OAuth group admission adapter; never a native controller. */
  readonly organizationGroup?: string;
  readonly pageId: string;
  readonly applicationId: string;
}
export interface HomeAuthorityChoice { readonly controllers: readonly string[]; readonly threshold: number }
export interface HomeAuthorityPolicy { readonly format: 'chronolog-authority/v1'; readonly controllers: readonly string[]; readonly threshold: number }
export declare const HOME_SETUP_FORMAT: 'tendriller-home-setup/v1';
export declare const HOME_INITIALIZATION_DOMAIN: 'tendriller-home-genesis/v1';
export declare const HOME_SETUP_KEY: 'home_owner_setup';
export declare function homeAuthorityPolicy(setup: HomeSetup, initializer: string, choice?: HomeAuthorityChoice): HomeAuthorityPolicy;
export declare function homeInitializationPayload(setup: HomeSetup, logId: string): {pageId:string;applicationId:string;scope:string;logId:string};
export declare function validHomeAuthorityPolicy(setup: HomeSetup, policy: unknown, initializer: string): boolean;

export declare function validHomeOutbox(policy: unknown): boolean;
