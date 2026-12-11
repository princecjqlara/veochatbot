/** Positive verification is time bounded. A failed refresh never reuses it. */
export function createAdmissionGate({check,now=Date.now,successMs=300000,failureMs=60000}) {
    let gate={ready:false,reason:'not_checked'},until=0,pending=null;
    return {async current(){
        if(now()<until)return gate;
        if(!pending)pending=(async()=>{
            let result;try{result=await check();}catch{result={ready:false,reason:'CLOUD_SCHEDULER_VERIFICATION_UNAVAILABLE'};}
            const checkedAt=now();until=checkedAt+(result.ready===true?successMs:failureMs);
            gate={...result,verifiedAt:new Date(checkedAt).toISOString(),validUntil:new Date(until).toISOString()};
            return gate;
        })().finally(()=>{pending=null;});
        return pending;
    }};
}
