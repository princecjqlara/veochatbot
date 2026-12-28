import {expect,it} from 'vitest';
import {outputLink,resourceLink} from '../video-links';

const input='https://drive.google.com/drive/folders/staff-assets?usp=sharing';
it('accepts Studio upload folders and separate output files or folders',()=>{
    expect(resourceLink(input)).toBe(input);
    for(const url of [
        'https://drive.google.com/file/d/finished-master/view?usp=drive_link',
        'https://drive.google.com/open?id=finished-master',
        'https://drive.google.com/drive/folders/review-published'
    ]) expect(outputLink(url,input)).toBe(url);
    expect(resourceLink('https://drive.google.com/file/d/finished-master/view')).toBeNull();
});

it('keeps the resource link internal even when presented under another Drive URL format',()=>{
    for(const url of [input,
        'https://drive.google.com/open?id=staff-assets',
        'https://drive.google.com/file/d/staff-assets/view?usp=sharing',
        'https://drive.google.com/drive/u/0/folders/staff-assets',
        'https://drive.google.com.evil.invalid/drive/folders/preview',
        'https://user:pass@drive.google.com/file/d/preview/view',
        'https://drive.google.com/open?id=preview&id=staff-assets',
        'https://drive.google.com/open?id=preview&redirect=unexpected',
        'http://drive.google.com/file/d/preview/view',
        'javascript:alert(1)',null,undefined
    ]) expect(outputLink(url,input)).toBeNull();
});
