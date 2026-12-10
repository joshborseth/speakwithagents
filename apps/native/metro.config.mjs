import { resolve } from "node:path"
import { NativeMetro } from "@effect/ui-native/node"
import { getDefaultConfig, mergeConfig } from "@react-native/metro-config"

const appRoot = import.meta.dirname
const monorepoRoot = resolve(appRoot, "../..")

// Development: Metro serves the TypeScript sources (Fast Refresh, no React).
// Release (NODE_ENV=production): Vite 8 pre-bundles and tree-shakes effect and
// effect/ui per platform, then Metro bundles that with React Native.
// watchFolders includes the Bun monorepo root so symlinks into root node_modules/.bun resolve.
export default NativeMetro.withEffectUi(
  mergeConfig(getDefaultConfig(appRoot), {
    watchFolders: [monorepoRoot],
    resolver: {
      nodeModulesPaths: [resolve(appRoot, "node_modules"), resolve(monorepoRoot, "node_modules")],
      unstable_enableSymlinks: true
    }
  }),
  { platforms: ["ios", "macos"] }
)
