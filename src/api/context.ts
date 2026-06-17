import {Request,Response} from "express";
import {PrismaClient} from "@prisma/client";


const prisma=new PrismaClient();


export async function getFlags(
req:Request,
res:Response
){

try{

const flags =
await prisma.ambiguityFlag.findMany({

where:{
 entityIds:{
  contains:req.params.entityId
 }
}

});


res.json({
entityId:req.params.entityId,
flags
});


}catch(error){

res.status(500).json({
message:"Failed to load flags"
});

}

}