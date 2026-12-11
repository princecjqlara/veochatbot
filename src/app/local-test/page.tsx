import { notFound } from 'next/navigation';
import Demo from './pilot-demo';
export const dynamic = 'force-dynamic';
export default function LocalTestPage() {
    if (process.env.VEO_LOCAL_TEST !== 'true') notFound();
    return <Demo />;
}
