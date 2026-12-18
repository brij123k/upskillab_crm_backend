import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'crypto';

/**
 * Lets only the Upskillab backend call the protected bootcamp endpoints.
 * The Upskillab backend sends the shared key (UPSKILLAB_CRM_API_KEY here, CRM_API_KEY there)
 * in the `x-api-key` header.
 */
@Injectable()
export class BootcampApiKeyGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const expected = this.config.get<string>('UPSKILLAB_CRM_API_KEY') || '';
    const provided = context.switchToHttp().getRequest().headers['x-api-key'];
    if (!expected || typeof provided !== 'string') throw new UnauthorizedException('Missing API key');

    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw new UnauthorizedException('Invalid API key');
    return true;
  }
}
