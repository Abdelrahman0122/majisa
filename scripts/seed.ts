import fs from "fs";
import path from "path";
import { ingestEvent } from "../src/ingest/ingestEvents";


async function main() {

  const filePath = path.join(
    process.cwd(),
    "seed",
    "events.json"
  );


  console.log("Loading:", filePath);


  const data = fs.readFileSync(
    filePath,
    "utf8"
  );


  const events = JSON.parse(data);


  console.log(
    `Found ${events.length} events`
  );


  for (const event of events) {

    try {

      const result = await ingestEvent(event);

      console.log(
        event.event_id,
        result.status
      );


    } catch(error) {

      console.error(
        "FAILED:",
        event.event_id,
        error
      );

    }

  }

}


main()
.catch(error => {
  console.error(error);
  process.exit(1);
});