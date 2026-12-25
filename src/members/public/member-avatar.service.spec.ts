import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../../config/configuration';
import { Member } from '../entities/member.entity';
import { MemberAvatarService } from './member-avatar.service';

const UPLOAD = 'https://media.example.org/avatars/a1.png';
const member = { id: 'Mmbr00000001', avatarUrl: UPLOAD } as Member;
const WEBP = new Uint8Array(Buffer.from('RIFF\x24\0\0\0WEBPVP8 ', 'latin1'));

describe('MemberAvatarService', () => {
  let service: MemberAvatarService;

  beforeEach(() => {
    const storage = { publicBaseUrl: 'https://media.example.org' };
    service = new MemberAvatarService({ get: () => storage } as unknown as ConfigService<
      AppConfig,
      true
    >);
  });

  afterEach(() => jest.restoreAllMocks());

  /** What the media host answers. It repeats the type that the member uploaded with. */
  function uploaded(bytes: Uint8Array<ArrayBuffer> | string, type = 'image/png'): void {
    const answer = new Response(bytes, { headers: { 'content-type': type } });
    Object.defineProperty(answer, 'url', { value: UPLOAD });
    jest.spyOn(global, 'fetch').mockResolvedValue(answer);
  }

  it('says what a picture is, not what it was uploaded as', async () => {
    uploaded(WEBP);
    expect(await service.fetchFor(member)).toEqual({
      buffer: Buffer.from(WEBP),
      contentType: 'image/webp',
    });
  });

  it('serves no text that was uploaded as a picture, and does not remember it', async () => {
    uploaded('{"id":"g1"}');
    expect(await service.fetchFor(member)).toBeNull();

    uploaded(WEBP);
    expect((await service.fetchFor(member))?.contentType).toBe('image/webp');
  });

  it('still refuses a type that is none of its own', async () => {
    uploaded(WEBP, 'image/svg+xml');
    expect(await service.fetchFor(member)).toBeNull();
  });
});
