import { AppError } from './errors.mjs';

export const SUPPORTED_NETWORKS = new Set([
  'solana', 'eth', 'base', 'bsc', 'polygon_pos', 'arbitrum', 'optimism', 'avax', 'sui',
]);
const EVM_NETWORKS = new Set(['eth', 'base', 'bsc', 'polygon_pos', 'arbitrum', 'optimism', 'avax']);
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const EVM_ADDRESS = /^0x[a-fA-F0-9]{40}$/;

export function validateNetwork(network = 'solana') {
  if (typeof network !== 'string' || !SUPPORTED_NETWORKS.has(network)) {
    throw new AppError(`Unsupported network: ${String(network)}.`, {
      code: 'INVALID_NETWORK', status: 400,
      details: { supportedNetworks: [...SUPPORTED_NETWORKS] },
    });
  }
  return network;
}

export function validateTokenAddress(address, network = 'solana') {
  if (typeof address !== 'string' || address.length > 128) {
    throw new AppError('A valid token address is required.', { code: 'INVALID_TOKEN_ADDRESS', status: 400 });
  }
  const valid = EVM_NETWORKS.has(network) ? EVM_ADDRESS.test(address) : network === 'solana' ? BASE58.test(address) : address.length >= 16 && /^[a-zA-Z0-9]+$/.test(address);
  if (!valid) {
    throw new AppError(`Token address format does not look valid for ${network}.`, {
      code: 'INVALID_TOKEN_ADDRESS', status: 400,
      details: { network },
    });
  }
  return address;
}

export function boundedInteger(value, { name, min = 1, max = 10, fallback = 1 } = {}) {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new AppError(`${name} must be an integer between ${min} and ${max}.`, { code: 'INVALID_ARGUMENT', status: 400 });
  }
  return number;
}
