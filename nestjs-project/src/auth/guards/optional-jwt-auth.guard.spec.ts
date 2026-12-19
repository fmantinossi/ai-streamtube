import { ExecutionContext } from '@nestjs/common';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import type { JwtPayload } from '../auth.types';
import { OptionalJwtAuthGuard } from './optional-jwt-auth.guard';

function makeContext(request: Record<string, unknown>): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

describe('OptionalJwtAuthGuard', () => {
  let guard: OptionalJwtAuthGuard;
  let jwtService: JwtService;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        JwtModule.register({
          secret: 'test-secret',
          signOptions: { expiresIn: '15m' },
        }),
      ],
      providers: [OptionalJwtAuthGuard],
    }).compile();
    guard = module.get(OptionalJwtAuthGuard);
    jwtService = module.get(JwtService);
  });

  it('should attach the user when the token is valid', async () => {
    const token = jwtService.sign({ sub: 'u1', email: 'a@b.c' });
    const request: { headers: Record<string, string>; user?: JwtPayload } = {
      headers: { authorization: `Bearer ${token}` },
    };

    await expect(guard.canActivate(makeContext(request))).resolves.toBe(true);

    expect(request.user?.sub).toBe('u1');
  });

  it('should continue as anonymous without a token', async () => {
    const request: { headers: Record<string, string>; user?: JwtPayload } = {
      headers: {},
    };

    await expect(guard.canActivate(makeContext(request))).resolves.toBe(true);

    expect(request.user).toBeUndefined();
  });

  it('should continue as anonymous, not 401, with an invalid token', async () => {
    const request: { headers: Record<string, string>; user?: JwtPayload } = {
      headers: { authorization: 'Bearer not-a-jwt' },
    };

    await expect(guard.canActivate(makeContext(request))).resolves.toBe(true);

    expect(request.user).toBeUndefined();
  });

  it('should continue as anonymous with an expired token', async () => {
    const token = jwtService.sign(
      { sub: 'u1', email: 'a@b.c' },
      { expiresIn: '-10s' },
    );
    const request: { headers: Record<string, string>; user?: JwtPayload } = {
      headers: { authorization: `Bearer ${token}` },
    };

    await guard.canActivate(makeContext(request));

    expect(request.user).toBeUndefined();
  });
});
