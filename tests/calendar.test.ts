import { describe, expect, test } from "bun:test";
import { filterCalendar, toCalendarItem } from "../src/lib/calendar";
const mapping={title:"title",body:"content",excerpt:null,image:"featured_image",slug:"slug"};
describe("calendar",()=>{
 test("maps scheduled en item",()=>{
  const i=toCalendarItem("posts",{id:"1",slug:"hello",status:"scheduled",locale:"en",scheduledAt:"2027-01-04T01:00:00Z",data:{title:"Hello",featured_image:{src:"https://x/c.jpg"}}},mapping,"https://senimankode.com","/blog/{slug}");
  expect(i?.url).toBe("https://senimankode.com/en/blog/hello"); expect(i?.cover).toBe("https://x/c.jpg");
 });
 test("dedupe slug locale and range",()=>{
  const a=toCalendarItem("posts",{id:"1",slug:"a",status:"scheduled",locale:"id",scheduledAt:"2027-01-04T01:00:00Z",data:{title:"A"}},mapping,"https://x","/blog/{slug}")!;
  expect(filterCalendar([a,a],"2027-01-01","2027-01-31")).toHaveLength(1);
  expect(filterCalendar([a],"2027-02-01")).toHaveLength(0);
 });
});
