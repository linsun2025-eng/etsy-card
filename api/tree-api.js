import card from '../lib/handlers/tree-card.js';
import upload from '../lib/handlers/tree-upload.js';
import uploadFile from '../lib/handlers/tree-upload-file.js';
import uploadComplete from '../lib/handlers/tree-upload-complete.js';
import uploadToken from '../lib/handlers/tree-upload-token.js';
const routes={card,upload,'upload-file':uploadFile,'upload-complete':uploadComplete,'upload-token':uploadToken};
export default async function handler(req,res){const h=routes[req.query?.action];if(!h)return res.status(404).json({ok:false,error:'not_found'});return h(req,res);}
