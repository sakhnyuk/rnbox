#import "../Pixels.h"
#import <ImageIO/ImageIO.h>
#include <assert.h>

void checkPixels(void) {
  RBPixels p;
  CGRect window = CGRectMake(0, 0, 390, 844);
  assert(!RBGetPixels(window, CGRectMake(-12, 10.25, 33.5, 844), 3, &p));
  assert(!RBGetPixels(window, CGRectMake(380, 0, 11, 1), 3, &p));
  assert(RBGetPixels(window, CGRectMake(0, 10.25, 21.5, 833.75), 3, &p));
  assert(CGSizeEqualToSize(p.size, CGSizeMake(1170, 2532)));
  assert(CGRectEqualToRect(p.crop, CGRectMake(0, 30, 65, 2502)));
  assert(!RBGetPixels(window, CGRectMake(390, 0, 4, 4), 3, &p));
  assert(!RBGetPixels(window, CGRectMake(NAN, 0, 4, 4), 3, &p));
  assert(!RBGetPixels(window, window, INFINITY, &p));
  assert(!RBGetPixels(CGRectMake(0, 0, 8193, 1), window, 1, &p));
  assert(!RBGetPixels(CGRectMake(0, 0, 4096, 2049), window, 1, &p));
  assert(RBGetPixels(CGRectMake(0, 0, 4096, 2048), window, 1, &p));
  assert(RBGetPixels(window, CGRectMake(15, 40, 2, 3), 2, &p));
  CGContextRef context = RBCreateBitmap(p);
  assert(context);
  CGContextSetRGBFillColor(context, 1, 0, 0, 1);
  CGContextFillRect(context, CGRectMake(15, 40, 2, 1));
  CGImageRef image = CGBitmapContextCreateImage(context);
  CGContextRelease(context);
  assert(image && CGImageGetWidth(image) == 4 && CGImageGetHeight(image) == 6);
  CFDataRef rgba = CGDataProviderCopyData(CGImageGetDataProvider(image));
  const UInt8 *bytes = CFDataGetBytePtr(rgba);
  assert(bytes[0] == 255 && bytes[3] == 255 && bytes[CGImageGetBytesPerRow(image)*2+3] == 0);
  CFRelease(rgba);
  assert(!RBEncodePNG(image, ^BOOL{ return YES; }));
  NSData *png = RBEncodePNG(image, ^BOOL{ return NO; });
  CGImageRelease(image);
  assert(png.length > 32);
  const UInt8 *header = png.bytes;
  assert(header[24] == 8 && header[25] == 6 && header[28] == 0);
  CGImageSourceRef source = CGImageSourceCreateWithData((__bridge CFDataRef)png, NULL);
  CGImageRef decoded = CGImageSourceCreateImageAtIndex(source, 0, NULL);
  assert(decoded && CGImageGetWidth(decoded) == 4 && CGImageGetHeight(decoded) == 6);
  CGImageRelease(decoded);
  CFRelease(source);

  // Incompressible opaque RGB exceeds the wire cap even though dimensions fit.
  window = CGRectMake(0, 0, 2048, 1536);
  assert(RBGetPixels(window, window, 1, &p));
  context = RBCreateBitmap(p);
  UInt8 *noise = CGBitmapContextGetData(context);
  size_t length = CGBitmapContextGetBytesPerRow(context) * CGBitmapContextGetHeight(context);
  arc4random_buf(noise, length);
  for (size_t i = 3; i < length; i += 4) noise[i] = 255;
  image = CGBitmapContextCreateImage(context);
  CGContextRelease(context);
  assert(image && !RBEncodePNG(image, ^BOOL{ return NO; }));
  CGImageRelease(image);
}
