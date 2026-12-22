import type React from 'react';
import BridgeFormContainer, {
  getUnsupportedRouteReason,
  type BridgeFormProps,
} from '../features/bridge/BridgeFormContainer';

/**
 * Thin public component boundary for the bridge form.
 *
 * The implementation lives in features/bridge so this shared components folder
 * remains guarded by targeted maintainability lint rules. Keep this file small:
 * bridge business logic should be added to feature hooks/helpers instead of
 * expanding this wrapper.
 *
 * Asset resolution for order construction is performed strictly inside the
 * container (see `resolveSupportedAssetStrict`). Unsupported tokens or routes
 * surface a typed unsupported-asset error rather than falling back to a native
 * asset. Lenient `resolve*` helpers are reserved for documented compatibility
 * and read-only paths only.
 */
export default function BridgeForm(props: BridgeFormProps): React.JSX.Element {
  return <BridgeFormContainer {...props} />;
}
export { getUnsupportedRouteReason };
</｜｜DSML｜｜ parameter>