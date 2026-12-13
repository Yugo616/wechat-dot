function jpegBlob(data: string) {
  const binary = atob(data), bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: 'image/jpeg' });
}

function draw(image: ImageBitmap, width = image.width) {
  const canvas = new OffscreenCanvas(width, Math.max(1, Math.round(image.height * width / image.width)));
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  image.close();
  return { ctx, canvas };
}

export async function decode(data: string) {
  return draw(await createImageBitmap(jpegBlob(data)));
}

export async function encode(canvas: OffscreenCanvas, quality: number): Promise<string> {
  const jpeg = await canvas.convertToBlob({ type: 'image/jpeg', quality });
  const bytes = new Uint8Array(await jpeg.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

export async function fitScreenshot(data: string, width: number, quality: number) {
  if (typeof OffscreenCanvas === 'undefined') return data;
  const image = await createImageBitmap(jpegBlob(data));
  if (image.width <= width) { image.close(); return data; }
  return encode(draw(image, width).canvas, quality / 100);
}
