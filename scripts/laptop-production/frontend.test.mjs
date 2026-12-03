import { describe,expect,it } from 'vitest';
import { frontendSourceAllowed } from './frontend.mjs';

describe('frontend source boundary',()=>{
    it('excludes API handlers, authentication middleware, test routes and environment files',()=>{
        for(const file of ['src/app/api/auth/[...nextauth]/route.ts','src/app/api/facebook/webhook/route.ts',
            'src/app/local-test/page.tsx','src/middleware.ts','src/app/somewhere/route.ts','src/.env.local',
            'src/lib/session.test.ts','public/.env.production'])expect(frontendSourceAllowed(file)).toBe(false);
    });
    it('keeps frontend pages, including dynamic contacts, assets and browser helpers',()=>{
        for(const file of ['src/app/layout.tsx','src/app/dashboard/contacts/[contactId]/page.tsx',
            'src/components/VeoSignIn.tsx','src/lib/local-contact-events.ts','src/app/globals.css','public/logo.png'])expect(frontendSourceAllowed(file)).toBe(true);
    });
});
