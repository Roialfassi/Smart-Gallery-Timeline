# Judging the app on your own photos

Everything measured so far used public photos and numbers. Whether the app picks *your* good
photos and makes stories *you* like, only you can say. Nobody has done this yet, so no document
here claims that people are satisfied.

Allow 30 to 40 minutes. Use a library you know well, with at least one family event and one trip.
Browse a folder rather than copying it: the app then changes nothing in it.

For other people there is `Docs/beta/`: a guide without technical words and a form for their notes.

## Before you start

1. Open the library and let it finish reading.
2. Library menu, **Review photos**, and start the analysis. Wait for it to end.
3. For the search questions: Settings, **Find by what photos show**. This downloads 40 MB
   once. Skip it if you prefer; the other questions work without.
4. Settings, **How good are the suggestions?** Turn on **Count while I use Review photos and
   Stories** if you want everyday use counted too. It is off until you do.

## The guided part (about 20 minutes)

Press **Try it on your photos**. Where two answers are shown, one is the app's and one comes from a
simple rule, in random order. You aren't told which, on purpose: choose what you like.

| Question | Try at least | What it tells |
|---|---|---|
| A family event | 3 events | Does the app choose better photos of people than an even spread over time? |
| A trip | 3 trips | The same for places. |
| Similar photos | 10 pairs | Is the suggested best shot the one you would keep? |
| Dark or blurred on purpose | one page | How often it flags a photo that is meant to look that way. |
| A story | 2 stories | Are the photos of a one-minute story well chosen? |
| Something you have | 10 searches | How many results are right, and whether something you know is missing. |
| Something you don't have | 10 searches | Whether it admits finding nothing, or is sure about something wrong. |

For the searches, use English words for what can be seen. Mix easy ones (*beach*, *dog*) with ones
that were weak in our own tests: small things (*spoon*, *mouse*), celebrations, night scenes.

## The free part (about 15 minutes)

Do these without help and note where you hesitate. That matters more than whether you succeed.

1. Make a story of a trip, change two photos, lock one scene, choose the rest again. Is the locked
   scene still there?
2. Make another draft and compare the two. Can you tell what is different?
3. Save the video and watch it to the end. Do titles stay long enough? Is anyone's head cut off?
   Does the music end well? Rate it from 1 to 5.
4. Find one photo you remember from years ago. How did you look for it?

## Reading the result

- Percentages appear from ten answers on. Fewer than about 30 answers still say little: 7 of 10
  can easily be chance.
- In the comparisons, the app is only better than the simple rule if you prefer it clearly more
  often, over 20 or more answers. *No difference* is a real answer.
- An unanswered suggestion is never counted as accepted, and dismissing one is counted apart.
- **Save report** shows the whole text first. It has totals only: no photos, names, places or
  search words. Nothing is sent; you decide whether to pass it on.
- **Delete all of it** removes every answer and count.

## What would change the app

| If you find | Then |
|---|---|
| The simple rule wins as often as the app | The way photos are chosen isn't worth its complexity and should be changed. |
| More than 1 in 5 similar groups is wrong | Groups should be stricter. |
| More than 1 in 10 "sure" search results is wrong | The limit in `src/services/discovery/relevance.js` is too low for real libraries. |
| Stories are rated 3 or lower | Look at what was removed by hand first; it says what the app chose badly. |
