import {expect,it,vi} from 'vitest';
import {createAdmissionGate} from './verification.mjs';
it('shares a bounded successful verification and makes only twelve checks per hour',async()=>{
 let time=0;const check=vi.fn(async()=>({ready:true,coordinator:true}));
 const gate=createAdmissionGate({check,now:()=>time});
 for(let second=0;second<3600;second++){time=second*1000;expect((await gate.current()).ready).toBe(true);}
 expect(check).toHaveBeenCalledTimes(12);
});
it('closes admission on a failed refresh and never reuses expired positive results',async()=>{
 let time=0;const check=vi.fn().mockResolvedValueOnce({ready:true}).mockRejectedValueOnce(Error()).mockResolvedValue({ready:true});
 const gate=createAdmissionGate({check,now:()=>time});await gate.current();time=300000;
 expect((await gate.current()).ready).toBe(false);time+=59999;expect((await gate.current()).ready).toBe(false);
 time++;expect((await gate.current()).ready).toBe(true);expect(check).toHaveBeenCalledTimes(3);
});
it('combines simultaneous refreshes without combining unrelated failures with success',async()=>{
 let finish;const check=vi.fn(()=>new Promise(resolve=>{finish=resolve;})),gate=createAdmissionGate({check});
 const one=gate.current(),two=gate.current();finish({ready:true});expect(await one).toEqual(await two);expect(check).toHaveBeenCalledTimes(1);
});
