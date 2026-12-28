'use client';

import { SessionProvider } from 'next-auth/react';
import { createContext, ReactNode } from 'react';

// Only expose the feature flag. Page IDs and user access stay on the server.
export const VideoEnabled = createContext(false);

export default function Providers({ children, videoEnabled = false }: { children: ReactNode; videoEnabled?: boolean }) {
    return (
        <SessionProvider 
            refetchInterval={5 * 60} // Refetch session every 5 minutes
            refetchOnWindowFocus={true} // Refetch when window gains focus
            refetchWhenOffline={false}
        >
            <VideoEnabled.Provider value={videoEnabled}>{children}</VideoEnabled.Provider>
        </SessionProvider>
    );
}
