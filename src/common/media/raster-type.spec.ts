import { rasterTypeOf } from './raster-type';

const bytes = (text: string) => Buffer.from(text, 'latin1');

describe('rasterTypeOf', () => {
  it.each([
    ['image/png', '\x89PNG\r\n\x1a\n\0\0\0\rIHDR'],
    ['image/jpeg', '\xff\xd8\xff\xe0\0\x10JFIF\0'],
    ['image/gif', 'GIF87a\x01\0\x01\0'],
    ['image/gif', 'GIF89a\x01\0\x01\0'],
    ['image/webp', 'RIFF\x24\0\0\0WEBPVP8 '],
    ['image/avif', '\0\0\0\x1cftypavif\0\0\0\0mif1miaf'],
    ['image/avif', '\0\0\0\x1cftypmif1\0\0\0\0avifmiaf'],
  ])('knows %s by its first bytes', (type, begin) => {
    expect(rasterTypeOf(bytes(begin))).toBe(type);
  });

  it.each([
    ['nothing', ''],
    ['a cut-off picture', '\x89PNG'],
    ['JSON', '{"id":"g1"}'],
    ['JSON with the marks of a picture', '[  "ftypavif"]'],
    ['JSON that names a picture', '"GIF89a"'],
    ['a drawing that can hold scripts', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
    ['a page', '<!doctype html><script>1</script>'],
    ['a sound in the same wrapper as WebP', 'RIFF\x24\0\0\0WAVEfmt '],
    ['a film in the same wrapper as AVIF', '\0\0\0\x18ftypmp42\0\0\0\0isom'],
  ])('takes %s for no picture', (_, begin) => {
    expect(rasterTypeOf(bytes(begin))).toBeNull();
  });
});
