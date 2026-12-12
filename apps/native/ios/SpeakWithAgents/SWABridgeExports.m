// Objective-C declarations that expose the Swift native modules to JavaScript.
//
// Only the module names the TypeScript asks for are declared (`device.module("<name>")` in
// apps/native/src/services). Each declared class must exist in this target with exactly that
// `@objc(<name>)`, and each selector must match the Swift method's `@objc(...)` selector: a
// missing class fails to link, and a selector without a matching method is dropped at runtime.
// Several of these classes are thin subclasses (for example `SWAHapticsAndSound` of
// `SWAFeedbackBridge`); React Native's interop layer finds the inherited methods, and the base
// classes are not exported as separate modules.

#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>

// AudioBridge.ts. Events: SWAAudioLevel, SWAAudioChunk (addListener/removeListeners come from
// RCTEventEmitter).
@interface RCT_EXTERN_MODULE(SWAAudioBridge, RCTEventEmitter)
RCT_EXTERN_METHOD(startCapture:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(stopCapture:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(playPcmChunk:(NSString *)base64
                  sampleRate:(nonnull NSNumber *)sampleRate)
RCT_EXTERN_METHOD(stopPlayback)
@end

// FeedbackService.ts
@interface RCT_EXTERN_MODULE(SWAHapticsAndSound, NSObject)
RCT_EXTERN_METHOD(pressToTalkTick)
RCT_EXTERN_METHOD(bargeInSnap)
RCT_EXTERN_METHOD(waitingChime:(NSString *)environment)
RCT_EXTERN_METHOD(thinkingPulse)
RCT_EXTERN_METHOD(actionConfirmTick)
@end

// LiveActivityService.ts
@interface RCT_EXTERN_MODULE(SWALiveActivity, NSObject)
RCT_EXTERN_METHOD(isSupported:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(startOrUpdate:(NSDictionary *)payload
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(endAll:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(sync:(NSDictionary *)payload)
@end

// GatewaySettingsStore.ts
@interface RCT_EXTERN_MODULE(SWAGatewaySettings, NSObject)
RCT_EXTERN_METHOD(load:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(save:(NSDictionary *)payload
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(clear:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(readClipboard:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(e2eLog:(NSString *)line)
@end
