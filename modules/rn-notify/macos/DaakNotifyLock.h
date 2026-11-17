#import <Foundation/Foundation.h>

// Fix round 1 of Task 3: the macOS banner gets no thumbnail attachment while
// the screen is locked. A lock screen with "Show previews: Always" would show
// the attachment. The title and the body still post.
//
// `session` is the result of CGSessionCopyCurrentDictionary(). Pure, so a
// harness can test it without a window server. Rules (the safe side):
// - a nil dictionary (no session, or the call failed): locked;
// - the key CGSSessionScreenIsLocked is absent: NOT locked. macOS adds the key
//   only while the screen is locked, so an unlocked session has no key;
// - the key holds a value that is not a number: locked (unknown state);
// - else the boolean value of the key.
static inline BOOL DaakNotifySessionLocked(NSDictionary *session) {
  if (session == nil) return YES;
  id value = session[@"CGSSessionScreenIsLocked"];
  if (value == nil) return NO;
  if (![value isKindOfClass:[NSNumber class]]) return YES;
  return [(NSNumber *)value boolValue];
}
