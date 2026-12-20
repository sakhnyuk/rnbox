#import "Pixels.h"
#import <ImageIO/ImageIO.h>

static BOOL finiteRect(CGRect r) {
  return isfinite(r.origin.x) && isfinite(r.origin.y) &&
      isfinite(r.size.width) && isfinite(r.size.height) && r.size.width > 0 && r.size.height > 0;
}

BOOL RBGetPixels(CGRect bounds, CGRect region, CGFloat scale, RBPixels *out) {
  if (!finiteRect(bounds) || !finiteRect(region) || !isfinite(scale) || scale <= 0 ||
      !CGPointEqualToPoint(bounds.origin, CGPointZero)) return NO;
  CGFloat w = round(bounds.size.width * scale), h = round(bounds.size.height * scale);
  if (w < 1 || h < 1 || w > 8192 || h > 8192 || w*h > 8388608) return NO;
  if (!CGRectContainsRect(bounds, region)) return NO;
  CGRect r = region;
  if (CGRectIsEmpty(r)) return NO;
  CGFloat x = floor(CGRectGetMinX(r)*scale), y = floor(CGRectGetMinY(r)*scale);
  CGFloat right = MIN(w, ceil(CGRectGetMaxX(r)*scale)), bottom = MIN(h, ceil(CGRectGetMaxY(r)*scale));
  if (right <= x || bottom <= y) return NO;
  *out = (RBPixels){CGSizeMake(w, h), CGRectMake(x, y, right-x, bottom-y), scale};
  return YES;
}

CGContextRef RBCreateBitmap(RBPixels p) {
  CGColorSpaceRef srgb = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
  CGContextRef ctx = CGBitmapContextCreate(NULL, p.crop.size.width, p.crop.size.height, 8, 0, srgb,
      kCGBitmapByteOrder32Big | (CGBitmapInfo)kCGImageAlphaPremultipliedLast);
  CGColorSpaceRelease(srgb);
  if (ctx) {
    CGContextTranslateCTM(ctx, -p.crop.origin.x, CGRectGetMaxY(p.crop));
    CGContextScaleCTM(ctx, p.scale, -p.scale);
  }
  return ctx;
}

typedef struct {
  __unsafe_unretained NSMutableData *data;
  BOOL (^__unsafe_unretained cancelled)(void);
  BOOL failed;
} RBWriter;

static size_t append(void *info, const void *buffer, size_t length) {
  RBWriter *writer = info;
  if (writer->failed || writer->cancelled() || length > 8388608 - writer->data.length) {
    writer->failed = YES;
    return 0;
  }
  [writer->data appendBytes:buffer length:length];
  return length;
}

NSData *RBEncodePNG(CGImageRef image, BOOL (^cancelled)(void)) {
  if (cancelled()) return nil;
  NSMutableData *data = [NSMutableData data];
  RBWriter writer = {data, cancelled, NO};
  CGDataConsumerCallbacks callbacks = {append, NULL};
  CGDataConsumerRef sink = CGDataConsumerCreate(&writer, &callbacks);
  if (!sink) return nil;
  CGImageDestinationRef dest = CGImageDestinationCreateWithDataConsumer(sink, CFSTR("public.png"), 1, NULL);
  CGDataConsumerRelease(sink);
  if (!dest) return nil;
  CGImageDestinationAddImage(dest, image, NULL);
  BOOL ok = CGImageDestinationFinalize(dest);
  CFRelease(dest);
  return ok && !writer.failed && data.length && !cancelled() ? data : nil;
}
