// Vercel Node function: adapts Node req/res to the app's web-standard handler.
import { createHandler } from '../lib/core.mjs';
import { getStore, getBlobStore } from '../lib/db.mjs';
let handler=null;
export default async function(req,res){
  try{
    if(!handler) handler=createHandler({store:getStore(), env:process.env, blobStore:getBlobStore});
    const proto=req.headers['x-forwarded-proto']||'https';
    let path=req.url; if(path.startsWith('/api/health')) path='/health'+path.slice(11);
    const url=`${proto}://${req.headers.host}${path}`;
    const chunks=[]; for await(const c of req) chunks.push(c);
    const body=Buffer.concat(chunks);
    const request=new Request(url,{method:req.method,headers:req.headers,
      body:['GET','HEAD'].includes(req.method)?undefined:body});
    const response=await handler(request);
    res.statusCode=response.status;
    response.headers.forEach((v,k)=>res.setHeader(k,v));
    res.end(Buffer.from(await response.arrayBuffer()));
  }catch(e){
    console.error(e);
    res.statusCode=500; res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({error:'internal error'}));
  }
}
