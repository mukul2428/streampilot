import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { ApolloProvider } from '@/lib/apollo/provider';
import './globals.css';

export const metadata: Metadata = {
  title: { default: 'StreamPilot', template: '%s · StreamPilot' },
  description: 'Movies and series, on every screen.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen">
        <ApolloProvider>{children}</ApolloProvider>
      </body>
    </html>
  );
}
