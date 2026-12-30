import card from '../lib/handlers/valentine-card.js';
import upload from '../lib/handlers/valentine-upload.js';
import uploadFile from '../lib/handlers/valentine-upload-file.js';
import uploadComplete from '../lib/handlers/valentine-upload-complete.js';
import uploadToken from '../lib/handlers/valentine-upload-token.js';
const routes={card,upload,'upload-file':uploadFile,'upload-complete':uploadComplete,'upload-token':uploadToken};
export default async function handler(req,res){const h=routes[req.query?.action];if(!h)return res.status(404).json({ok:false,error:'not_found'});return h(req,res);}
