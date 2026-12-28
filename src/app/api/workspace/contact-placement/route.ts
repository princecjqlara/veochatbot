import {NextRequest,NextResponse} from 'next/server';
import {getSessionFromRequest} from '@/lib/get-session';
import {getSupabaseAdmin} from '@/lib/supabase';

export const dynamic='force-dynamic';
const reply=(data:unknown,status=200)=>NextResponse.json(data,{status,headers:{'Cache-Control':'no-store'}});
export async function GET(request:NextRequest){
    try{
        const session=await getSessionFromRequest(request);
        if(!session?.user?.id)return reply({error:'Sign in required'},401);
        if(session.user.role!=='owner')return reply({error:'Owner access required'},403);
        const {error,data}=await getSupabaseAdmin(request.signal).rpc('veo_contact_placement_counts',{p_actor:session.user.id});
        if(error?.code==='42501')return reply({error:'Owner access required'},403);
        if(error||!data)throw Error();
        const {total,pinned,local,second,third}=data;
        if(![total,pinned,local,second,third].every(n=>Number.isSafeInteger(n)&&n>=0)
            ||pinned>total||total!==local+second+third)throw Error();
        const calendar=data.calendar;
        if(calendar!=null){
            if(![calendar.second,calendar.third,calendar.total].every(n=>Number.isSafeInteger(n)&&n>=0)
                ||calendar.second+calendar.third!==calendar.total)throw Error();
            return reply({total,pinned,local,second,third,calendar:{
                total:calendar.total,second:calendar.second,third:calendar.third
            }});
        }
        return reply({total,pinned,local,second,third});
    }catch{return reply({error:'Contact counts unavailable'},503);}
}
