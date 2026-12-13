import type { TracePierClient, TracePierClientOptions, GuardInput, GuardResponse, Run } from './index.js';

export interface TracePierAgentKitPlugin {
  name: 'tracepier';
  methods: {
    tracepierGuard(input: GuardInput): Promise<GuardResponse>;
    tracepierTokenSafety(tokenAddress: string): Promise<Run>;
    tracepierWalletHealth(walletAddress?: string): Promise<Run>;
    [key: string]: any;
  };
  actions: any[];
  initialize(agent: any): void;
}

/** Pass `zod` when your project has more than one zod copy: the one Solana Agent Kit resolves. */
export declare function createTracePierPlugin(options: Partial<TracePierClientOptions> & { client?: TracePierClient; zod?: any }): TracePierAgentKitPlugin;
export default createTracePierPlugin;
