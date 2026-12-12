import type { NodexClient, NodexClientOptions, GuardInput, GuardResponse, Run } from './index.js';

export interface NodexAgentKitPlugin {
  name: 'nodex';
  methods: {
    nodexGuard(input: GuardInput): Promise<GuardResponse>;
    nodexTokenSafety(tokenAddress: string): Promise<Run>;
    nodexWalletHealth(walletAddress?: string): Promise<Run>;
    [key: string]: any;
  };
  actions: any[];
  initialize(agent: any): void;
}

/** Pass `zod` when your project has more than one zod copy: the one Solana Agent Kit resolves. */
export declare function createNodexPlugin(options: Partial<NodexClientOptions> & { client?: NodexClient; zod?: any }): NodexAgentKitPlugin;
export default createNodexPlugin;
