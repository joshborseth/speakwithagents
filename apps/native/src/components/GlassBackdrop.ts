import { Glass, type GlassMaterial } from "@effect/ui-native/kit"
import type * as Native from "@effect/ui-native/Native"

/**
 * A glass layer behind a surface's content. It has no children: put it first
 * among the surface's children, and give the surface `overflow: "hidden"` and
 * its `borderRadius`, so the surface's own (clamped) shape clips the glass.
 *
 * Why not children inside `Glass`: its native view mounts them in the effect
 * view's `contentView`, clipped to the effect's `cornerRadius`, and passes that
 * radius to UIKit/AppKit unclamped. With our pill radius (999) the dock and the
 * agent capsule drew an empty pill on both platforms. React Native clamps a
 * view's own `borderRadius` to its size, so the shape lives on the surface and
 * the glass here has no radius of its own.
 */
export const GlassBackdrop = <Msg>(
  h: Native.H<Msg>,
  material: GlassMaterial
) =>
  Glass(h, { props: { cornerRadius: 0, material } }).style({
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    pointerEvents: "none"
  })
