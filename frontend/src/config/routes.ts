/**
 * Route-specific configuration layer.
 *
 * Route config describes which bridge directions are supported, their token
 * metadata, and validation rules. It is independent from the network layer
 * so that adding a new route does not require touching network resolution.
 */

export type SupportedChain = 'ethereum' | 'stellar' | 'solana';

export type BridgeDirection =
  | 'eth_to_xlm'
  | 'xlm_to_eth'
  | 'eth_to_sol'
  | 'sol_to_eth'
  | 'xlm_to_sol'
  | 'sol_to_xlm';

/**
 * Stable explanation returned whenever a planned (not yet live) route is
 * requested. Consumers must surface this message instead of prompting for a
 * wallet or constructing a transaction.
 */
export const PLANNED_ROUTE_MESSAGE =
  'This route is planned but not yet active. It cannot be used until it is explicitly activated.';

/**
 * Explicit activation switch for planned routes. Planned routes are never
 * surfaced for wallet submission unless this flag is enabled.
 */
export const PLANNED_ROUTES_ACTIVATED = false;

export interface RouteToken {
  symbol: string;
  name: string;
  chain: SupportedChain;
  decimals: number;
  logo: string;
}

export interface BridgeRoute {
  direction: BridgeDirection;
  fromToken: RouteToken;
  toToken: RouteToken;
  requiresWallet: (wallets: { eth?: string; stellar?: string; solana?: string }) => boolean;
}

export const ROUTE_TOKENS: Record<string, RouteToken> = {
  ETH: {
    symbol: 'ETH',
    name: 'Ether',
    chain: 'ethereum',
    decimals: 18,
    logo: '/images/eth.png',
  },
  XLM: {
    symbol: 'XLM',
    name: 'Lumens',
    chain: 'stellar',
    decimals: 7,
    logo: '/images/xlm.png',
  },
  SOL: {
    symbol: 'SOL',
    name: 'Solana',
    chain: 'solana',
    decimals: 9,
    logo: '/images/sol.svg',
  },
};

export const SUPPORTED_ROUTES: BridgeRoute[] = [
  {
    direction: 'eth_to_xlm',
    fromToken: ROUTE_TOKENS.ETH,
    toToken: ROUTE_TOKENS.XLM,
    requiresWallet: (w) => Boolean(w.eth && w.stellar),
  },
  {
    direction: 'xlm_to_eth',
    fromToken: ROUTE_TOKENS.XLM,
    toToken: ROUTE_TOKENS.ETH,
    requiresWallet: (w) => Boolean(w.eth && w.stellar),
  },
  {
    direction: 'eth_to_sol',
    fromToken: ROUTE_TOKENS.ETH,
    toToken: ROUTE_TOKENS.SOL,
    requiresWallet: (w) => Boolean(w.eth && w.solana),
  },
  {
    direction: 'sol_to_eth',
    fromToken: ROUTE_TOKENS.SOL,
    toToken: ROUTE_TOKENS.ETH,
    requiresWallet: (w) => Boolean(w.eth && w.solana),
  },
];

/**
 * Routes declared as planned in the SDK route registry. They are known to the
 * frontend so they can be rejected with a stable explanation, but they are not
 * selectable for wallet submission unless explicitly activated.
 */
export const PLANNED_ROUTES: BridgeDirection[] = ['xlm_to_sol', 'sol_to_xlm'];

export function getRoute(direction: BridgeDirection): BridgeRoute | undefined {
  return SUPPORTED_ROUTES.find((r) => r.direction === direction);
}

export function isRouteSupported(direction: BridgeDirection): boolean {
  return SUPPORTED_ROUTES.some((r) => r.direction === direction);
}

export function isPlannedRoute(direction: BridgeDirection): boolean {
  return PLANNED_ROUTES.includes(direction);
}

/**
 * Returns true only when a route may be surfaced for wallet submission. Live
 * routes are always available; planned routes require explicit activation.
 */
export function isRouteAvailable(direction: BridgeDirection): boolean {
  if (isRouteSupported(direction)) {
    return true;
  }
  return isPlannedRoute(direction) && PLANNED_ROUTES_ACTIVATED;
}

/**
 * Returns the stable rejection explanation for a planned route, or undefined
 * when the route is live (or activated).
 */
export function getRouteRejectionReason(direction: BridgeDirection): string | undefined {
  if (isRouteAvailable(direction)) {
    return undefined;
  }
  if (isPlannedRoute(direction)) {
    return PLANNED_ROUTE_MESSAGE;
  }
  return `Unsupported route: ${direction}`;
}
