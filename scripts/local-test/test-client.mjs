import { createHmac } from 'node:crypto';
export class Session {
    constructor(origin='http://127.0.0.1:3210'){this.origin=origin;this.cookies=new Map();}
    async request(endpoint,init={}){
        const headers=new Headers(init.headers);headers.set('cookie',[...this.cookies.values()].join('; '));
        const response=await fetch(this.origin+endpoint,{...init,headers,redirect:'manual'});
        for(const value of response.headers.getSetCookie()){const cookie=value.split(';')[0];this.cookies.set(cookie.split('=')[0],cookie);}
        return response;
    }
    async login(account){
        const csrf=await (await this.request('/api/auth/csrf')).json();
        const response=await this.request('/api/auth/callback/credentials',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded',origin:this.origin},
            body:new URLSearchParams({email:account.email,password:account.password,csrfToken:csrf.csrfToken,callbackUrl:this.origin+'/dashboard',json:'true'})});
        const result=await response.json();if(response.status!==200||result.url?.includes('error='))throw Error('Pilot login failed: '+result.url);
        return this;
    }
}
export function jwt(c,role='service_role'){
    const encode=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
    const payload=encode({alg:'HS256',typ:'JWT'})+'.'+encode({role,exp:Math.floor(Date.now()/1000)+60});
    return payload+'.'+createHmac('sha256',c.jwtSecret).update(payload).digest('base64url');
}
export function rest(c,endpoint,init={}){return fetch('http://127.0.0.1:'+c.restPort+endpoint,{...init,headers:{authorization:'Bearer '+jwt(c),'x-veo-local-instance':c.instance,'content-type':'application/json',...init.headers}});}
