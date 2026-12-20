#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>

// Coordinates are in window points on input and integer, top-left pixels on output.
typedef struct {
  CGSize size;
  CGRect crop;
  CGFloat scale;
} RBPixels;

BOOL RBGetPixels(CGRect bounds, CGRect region, CGFloat scale, RBPixels *out);
CGContextRef RBCreateBitmap(RBPixels pixels) CF_RETURNS_RETAINED;
NSData *RBEncodePNG(CGImageRef image, BOOL (^cancelled)(void));
