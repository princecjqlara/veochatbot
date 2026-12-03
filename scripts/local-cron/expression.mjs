function field(text,low,high){
    const values=new Set();
    for(const term of text.split(',')){
        const parts=term.split('/');if(parts.length>2||parts.some(part=>!part))throw Error('Invalid cron field');
        const [range,stepText]=parts,step=stepText===undefined?1:Number(stepText);
        if(!Number.isInteger(step)||step<1||step>high-low+1)throw Error('Invalid cron step');
        let start,end;
        if(range==='*'){start=low;end=high;}
        else if(/^\d+-\d+$/.test(range)){[start,end]=range.split('-').map(Number);}
        else if(/^\d+$/.test(range)){start=Number(range);end=stepText===undefined?start:high;}
        else throw Error('Numeric cron fields required');
        if(start<low||end>high||start>end)throw Error('Cron field outside bounds');
        for(let value=start;value<=end;value+=step)values.add(value);
    }return {values,unrestricted:text==='*'};
}
export function cronMatches(expression,at){
    const parts=expression.trim().split(/\s+/);if(parts.length!==5||!Number.isFinite(at.getTime()))throw Error('Five UTC cron fields and valid date required');
    const [minute,hour,day,month,weekday]=parts.map((part,index)=>field(part,...[[0,59],[0,23],[1,31],[1,12],[0,7]][index]));
    const dayMatches=day.values.has(at.getUTCDate()),weekMatches=weekday.values.has(at.getUTCDay())||(at.getUTCDay()===0&&weekday.values.has(7));
    const calendar=day.unrestricted&&weekday.unrestricted?true:day.unrestricted?weekMatches:weekday.unrestricted?dayMatches:dayMatches||weekMatches;
    return minute.values.has(at.getUTCMinutes())&&hour.values.has(at.getUTCHours())&&month.values.has(at.getUTCMonth()+1)&&calendar;
}
