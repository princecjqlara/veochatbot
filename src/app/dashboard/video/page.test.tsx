import {act, create, type ReactTestRenderer} from 'react-test-renderer';
import {afterEach,expect,it,vi} from 'vitest';
import VideoPage from './page';

vi.mock('next/link',()=>({default:'a'}));

let tree:ReactTestRenderer;
afterEach(()=>{
    act(()=>tree?.unmount());
    vi.unstubAllGlobals();
});

async function board(phase:string,options:{owner?:boolean;serviceOrders?:boolean;issue?:string}={}) {
    const order={id:'project',contact_id:'client',customer:'Example',page_id:'page',staff:'Editor',
        script_version:1,details:{},script:'Script',orders:[],phase,issue:options.issue,state:{
            studio:true,resourceUrl:'https://drive.google.com/drive/folders/resource123'
        }};
    vi.stubGlobal('fetch',vi.fn(async()=>Response.json({count:1,owner:!!options.owner,serviceOrders:options.serviceOrders,
        projects:[order],pages:[{id:'page',name:'Studio Page'}]})));
    await act(async()=>{tree=create(<VideoPage/>);});
    return JSON.stringify(tree.toJSON());
}

it('gives staff the approved files and upload action without the contact folder or owner settings',async()=>{
    const html=await board('uploads');
    const links=tree.root.findAllByType('a').map(link=>link.props.href);
    expect(links).toEqual(expect.arrayContaining(['https://drive.google.com/drive/folders/resource123']));
    for(const link of ['page','contact','root','input']) expect(links).not.toContain(link);
    expect(html).toContain('Files ready');
    expect(html).not.toContain('Production and payments');
    expect(tree.root.findAllByProps({name:'viewer'})).toHaveLength(0);
});

it('explains why service orders are unavailable and leaves the deposit option available',async()=>{
    const html=await board('staff',{owner:true,serviceOrders:false});
    expect(html).toContain('Production and payments');
    expect(html).toContain('New service orders require reviewed deals');
    expect(html).toContain('Request deposit');
    expect(html).not.toContain('Create order');
});

it('does not let staff restart a running Studio job on a temporary polling error',async()=>{
    const html=await board('rendering',{issue:'Waiting to reconnect'});
    expect(html).toContain('Waiting to reconnect');
    expect(html).not.toContain('Retry failed step');
    expect(html).not.toContain('Files ready');
});
