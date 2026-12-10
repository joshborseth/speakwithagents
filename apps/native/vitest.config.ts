import { NativeVitest } from "@effect/ui-native/node"
import { defineConfig } from "vitest/config"

// Lets Node tests import @effect/ui-native/kit (compiles RN's Flow sources).
// platform "ios" (default) loads react-native; "macos" loads react-native-macos.
export default defineConfig({
  plugins: [NativeVitest.plugin({ platform: process.env.RN_PLATFORM === "macos" ? "macos" : "ios" })],
  test: { include: ["test/**/*.test.ts"] }
})
