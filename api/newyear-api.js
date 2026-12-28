import card from '../lib/handlers/newyear-card.js';
import upload from '../lib/handlers/newyear-upload.js';
import uploadComplete from '../lib/handlers/newyear-upload-complete.js';
import uploadToken from '../lib/handlers/newyear-upload-token.js';
const routes={card,upload,'upload-complete':uploadComplete,'upload-token':uploadToken};
export default async function handler(req,res){const h=routes[req.query?.action];if(!h)return res.status(404).json({ok:false,error:'not_found'});return h(req,res);}
