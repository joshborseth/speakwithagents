#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>

@interface RCT_EXTERN_MODULE(SWAAudioBridge, RCTEventEmitter)
RCT_EXTERN_METHOD(startCapture:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(stopCapture:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(playPcmChunk:(NSString *)base64
                  sampleRate:(nonnull NSNumber *)sampleRate)
RCT_EXTERN_METHOD(stopPlayback)
@end

@interface RCT_EXTERN_MODULE(SWAFeedbackBridge, NSObject)
RCT_EXTERN_METHOD(pressToTalkTick)
RCT_EXTERN_METHOD(bargeInSnap)
RCT_EXTERN_METHOD(waitingChime:(NSString *)environment)
RCT_EXTERN_METHOD(thinkingPulse)
RCT_EXTERN_METHOD(actionConfirmTick)
@end

@interface RCT_EXTERN_MODULE(SWAHapticsAndSound, NSObject)
RCT_EXTERN_METHOD(pressToTalkTick)
RCT_EXTERN_METHOD(bargeInSnap)
RCT_EXTERN_METHOD(waitingChime:(NSString *)environment)
RCT_EXTERN_METHOD(thinkingPulse)
RCT_EXTERN_METHOD(actionConfirmTick)
@end

@interface RCT_EXTERN_MODULE(SWALiveActivityBridge, NSObject)
RCT_EXTERN_METHOD(isSupported:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(startOrUpdate:(NSDictionary *)payload
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(endAll:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(sync:(NSDictionary *)payload)
@end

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
@end
