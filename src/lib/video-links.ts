// VEO only validates links. Studio owns the files and access controls.
function driveLink(value: unknown) {
    if (typeof value!=='string' || value.length>1400 || /[\s\\]/.test(value)) return null;
    try {
        const url=new URL(value);
        if (url.origin!=='https://drive.google.com' || url.username || url.password || url.hash) return null;
        const folder=url.pathname.match(/^\/drive\/(?:u\/\d+\/)?folders\/([\w-]{5,180})\/?$/);
        const file=url.pathname.match(/^\/file\/d\/([\w-]{5,180})\/view\/?$/);
        const open=url.pathname==='/open' && url.searchParams.getAll('id').length===1;
        const id=folder?.[1] || file?.[1] || (open ? url.searchParams.get('id') : null);
        if (!id || !/^[\w-]{5,180}$/.test(id) || (!open && url.searchParams.has('id'))) return null;
        for (const key of url.searchParams.keys()) if (!['id','usp','resourcekey','authuser'].includes(key)) return null;
        return {id,folder:!!folder,url:url.href};
    } catch {return null;}
}

export function resourceLink(value: unknown) {
    const link=driveLink(value);
    return link?.folder ? link.url : null;
}
export function outputLink(value: unknown,resource: unknown) {
    const output=driveLink(value), input=driveLink(resource);
    return input?.folder && output && output.id!==input.id ? output.url : null;
}
