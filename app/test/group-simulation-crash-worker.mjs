import fs from 'node:fs';
import {simulationFixture} from './group-simulation-fixture.mjs';
const f=await simulationFixture();
f.accounts[0].conn.afterAccept=receipt=>{fs.writeFileSync(process.argv[2],JSON.stringify({directory:f.directory,roleId:f.roles[0].id,receipt,accepted:f.env.network.accepted}));process.exit(79);};
await f.deliver(f.publish());
throw Error('crash hook was not reached');
