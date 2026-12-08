export interface HomeSetup {
  readonly format: 'tendriller-home-setup/v1';
  readonly kind: 'personal' | 'organization';
  readonly scope: string;
  /** Classical OAuth group admission adapter; never a native controller. */
  readonly organizationGroup?: string;
  readonly pageId: string;
  readonly applicationId: string;
}
export declare const HOME_SETUP_FORMAT: 'tendriller-home-setup/v1';
export declare const HOME_INITIALIZATION_DOMAIN: 'tendriller-home-genesis/v1';
export declare const HOME_SETUP_KEY: 'home_owner_setup';
export declare function homeInitializationPayload(setup: HomeSetup, logId: string): {pageId:string;applicationId:string;scope:string;logId:string};

export declare function validHomeOutbox(policy: unknown): boolean;
