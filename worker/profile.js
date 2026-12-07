// VARIO PAY profile routes for the existing Cloudflare Worker.
// Bind a Cloudflare R2 bucket named PROFILE_PHOTOS to this Worker.
// Import handleProfileRequest and call it before the existing route handlers.

const PROFILE_MAX_BYTES = 1_500_000;
const PROFILE_ALLOWED_TYPES = new Set(["image/jpeg","image/png","image/webp"]);

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(byte=>byte.toString(16).padStart(2,"0")).join("");
}

function json(data,status=200){
  return new Response(JSON.stringify(data),{
    status,
    headers:{
      "Content-Type":"application/json; charset=utf-8",
      "Cache-Control":"no-store",
      "Access-Control-Allow-Origin":"*",
      "Access-Control-Allow-Headers":"Content-Type, Authorization",
      "Access-Control-Allow-Methods":"GET, PUT, DELETE, OPTIONS"
    }
  });
}

function parseDataUrl(value){
  const match=typeof value==="string" && value.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
  if(!match) return null;
  const binary=atob(match[2]);
  if(binary.length>PROFILE_MAX_BYTES) return null;
  const bytes=new Uint8Array(binary.length);
  for(let i=0;i<binary.length;i++) bytes[i]=binary.charCodeAt(i);
  return {type:match[1],bytes};
}

async function authenticatedUser(request,env){
  const authorization=request.headers.get("Authorization")||"";
  const token=authorization.startsWith("Bearer ")?authorization.slice(7):"";
  if(!token) return null;
  const tokenHash=await sha256Hex(token);
  const row=await env.DB.prepare(
    "SELECT users.id AS user_id, sessions.expires_at AS expires_at FROM sessions JOIN users ON users.id=sessions.user_id WHERE sessions.token_hash=? LIMIT 1"
  ).bind(tokenHash).first();
  if(!row) return null;
  const expires=Date.parse(row.expires_at);
  if(!Number.isFinite(expires)||expires<=Date.now()) return null;
  return row.user_id;
}

export async function handleProfileRequest(request,env){
  const url=new URL(request.url);
  if(url.pathname!=="/api/profile") return null;
  if(request.method==="OPTIONS") return new Response(null,{status:204,headers:{
    "Access-Control-Allow-Origin":"*",
    "Access-Control-Allow-Headers":"Content-Type, Authorization",
    "Access-Control-Allow-Methods":"GET, PUT, DELETE, OPTIONS"
  }});
  if(!["GET","PUT","DELETE"].includes(request.method)) return json({success:false,error:"Method not allowed."},405);
  if(!env.DB || !env.PROFILE_PHOTOS) return json({success:false,error:"Profile storage is not configured."},503);

  const userId=await authenticatedUser(request,env);
  if(!userId) return json({success:false,error:"Please sign in again."},401);
  const objectKey="profile-photos/"+userId;

  if(request.method==="GET"){
    const [user,photo]=await Promise.all([
      env.DB.prepare("SELECT full_name FROM users WHERE id=?").bind(userId).first(),
      env.PROFILE_PHOTOS.get(objectKey)
    ]);
    let photoDataUrl=null;
    if(photo){
      const bytes=new Uint8Array(await photo.arrayBuffer());
      let binary="";
      for(let i=0;i<bytes.length;i+=0x8000) binary+=String.fromCharCode(...bytes.subarray(i,i+0x8000));
      photoDataUrl="data:"+(photo.httpMetadata?.contentType||"image/jpeg")+";base64,"+btoa(binary);
    }
    return json({success:true,profile:{displayName:user?.full_name||"",photoDataUrl}});
  }

  if(request.method==="PUT"){
    let body;
    try{body=await request.json();}catch{return json({success:false,error:"Invalid request body."},400);}
    if(typeof body.displayName==="string"){
      const displayName=body.displayName.trim();
      if(!displayName||displayName.length>80) return json({success:false,error:"Name must be between 1 and 80 characters."},400);
      await env.DB.prepare("UPDATE users SET full_name=? WHERE id=?").bind(displayName,userId).run();
    }
    if(body.photoDataUrl!==undefined){
      const photo=parseDataUrl(body.photoDataUrl);
      if(!photo) return json({success:false,error:"Use a JPEG, PNG, or WebP image under 1.5 MB."},400);
      await env.PROFILE_PHOTOS.put(objectKey,photo.bytes,{httpMetadata:{contentType:photo.type}});
    }
    const user=await env.DB.prepare("SELECT full_name FROM users WHERE id=?").bind(userId).first();
    return json({success:true,profile:{displayName:user?.full_name||""}});
  }

  await env.PROFILE_PHOTOS.delete(objectKey);
  return json({success:true});
}
