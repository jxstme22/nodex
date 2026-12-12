import type { NodexClient, NodexClientOptions } from './index.js';

export interface NodexElizaPlugin {
  name: 'nodex-guard';
  description: string;
  actions: any[];
}

/** Reads NODEX_API_KEY and NODEX_BASE_URL from runtime settings unless a client or apiKey is passed. */
export declare function createNodexElizaPlugin(options?: Partial<NodexClientOptions> & { client?: NodexClient }): NodexElizaPlugin;
export declare const nodexGuardPlugin: NodexElizaPlugin;
export default nodexGuardPlugin;
