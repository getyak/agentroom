# Pile In product demo

This 14.8-second launch film follows Weekend plans from group creation to a saved shared note. The English interface reconstructs the supported visitor workflow with synthetic people and a fictional trip. The [guest group documentation](../../../docs/personal/guest-playrooms.md) describes the corresponding product controls.

The four HyperFrames scenes live in `compositions/`. Open the project with `hyperframes preview apps/marketing/film` from the repository root. The score is original, and `make-score.py` generates its raw mono PCM.

```sh
python3 apps/marketing/film/make-score.py |
  ffmpeg -f s16le -ar 44100 -ac 1 -i - -c:a aac -b:a 96k apps/marketing/film/assets/score.m4a
hyperframes check apps/marketing/film
hyperframes render apps/marketing/film --workers 1 --crf 22 --output apps/marketing/public/pile-in-film.mp4
```

On shared hosts, make a managed external copy of the film project for checks, snapshots and rendering, then copy the reviewed compact media back to the public directory.
