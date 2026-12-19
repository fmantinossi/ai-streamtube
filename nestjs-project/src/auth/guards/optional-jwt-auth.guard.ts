import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { BEARER_PREFIX } from '../auth.constants';
import type { JwtPayload } from '../auth.types';

/**
 * For `@Public()` routes whose response depends on who is asking. Attaches the
 * user when a valid bearer token is present; otherwise the caller stays
 * anonymous. An invalid token never produces a 401.
 */
@Injectable()
export class OptionalJwtAuthGuard implements CanActivate {
  constructor(private readonly jwtService: JwtService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context
      .switchToHttp()
      .getRequest<{ headers: Record<string, string>; user?: JwtPayload }>();
    const authHeader = request.headers?.authorization;

    if (authHeader?.startsWith(BEARER_PREFIX)) {
      try {
        request.user = await this.jwtService.verifyAsync<JwtPayload>(
          authHeader.slice(BEARER_PREFIX.length),
        );
      } catch {
        // Invalid or expired token: continue as anonymous.
      }
    }
    return true;
  }
}
