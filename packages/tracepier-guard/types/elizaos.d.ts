import type { TracePierClient, TracePierClientOptions } from './index.js';

export interface TracePierElizaPlugin {
  name: 'tracepier-guard';
  description: string;
  actions: any[];
}

/** Reads TRACEPIER_API_KEY and TRACEPIER_BASE_URL from runtime settings unless a client or apiKey is passed. */
export declare function createTracePierElizaPlugin(options?: Partial<TracePierClientOptions> & { client?: TracePierClient }): TracePierElizaPlugin;
export declare const tracepierGuardPlugin: TracePierElizaPlugin;
export default tracepierGuardPlugin;
