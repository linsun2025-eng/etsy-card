import card from '../lib/handlers/card.js';
import upload from '../lib/handlers/upload.js';
import uploadFile from '../lib/handlers/upload-file.js';
import uploadComplete from '../lib/handlers/upload-complete.js';
import uploadToken from '../lib/handlers/upload-token.js';
const routes={card,upload,'upload-file':uploadFile,'upload-complete':uploadComplete,'upload-token':uploadToken};
export default async function handler(req,res){const h=routes[req.query?.action];if(!h)return res.status(404).json({ok:false,error:'not_found'});return h(req,res);}
