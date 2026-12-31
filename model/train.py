"""Train one tiny flow-matching network per shape and export it for the browser.

    python train.py name --font MonaSans.ttf --minutes 4

Only the two lettering shapes need the font: the variable MonaSans[wdth,wght].ttf from
https://github.com/google/fonts/tree/main/ofl/monasans

The network learns the velocity that carries Gaussian noise (t=0) to the shape (t=1).
js/field.js runs the exported weights in a fragment shader.
"""
import argparse
import math
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F

import shapes

HERE = Path(__file__).parent
NOISE = 0.75  # std of the starting noise, must match js/field.js
WIDTH = 128


class Velocity(torch.nn.Module):
    def __init__(self, high):
        super().__init__()
        self.register_buffer("B", torch.cat([torch.randn(10, 2) * 1.5, torch.randn(22, 2) * high]))
        self.a = torch.nn.Linear(64 + 2 + 8, WIDTH)
        self.b = torch.nn.Linear(WIDTH, WIDTH)
        self.c = torch.nn.Linear(WIDTH, WIDTH)
        self.o = torch.nn.Linear(WIDTH, 2)

    def forward(self, x, t):
        p = x @ self.B.T
        q = t * torch.tensor([1.0, 2.0, 4.0, 8.0]) * math.pi / 2
        h = F.silu(self.a(torch.cat([p.sin(), p.cos(), x, q.sin(), q.cos()], 1)))
        h = h + F.silu(self.b(h))
        h = h + F.silu(self.c(h))
        return self.o(h)


def match(a, b, m=64, k=8):
    """Pair noise with nearby data in small groups, so paths are straighter."""
    for axis, size in ((0, m), (1, k)):
        a, b = a.view(-1, size, 2), b.view(-1, size, 2)
        a = a.gather(1, a[..., axis].argsort(1)[..., None].expand(-1, -1, 2)).reshape(-1, 2)
        b = b.gather(1, b[..., axis].argsort(1)[..., None].expand(-1, -1, 2)).reshape(-1, 2)
    return a, b


def load_points(im, rng, n=400_000):
    a = np.asarray(im, float)
    yy, xx = np.divmod(rng.choice(a.size, n, p=(a / a.sum()).ravel()), shapes.W)
    x = (xx + rng.random(n)) / shapes.S - 1.8
    y = 1.2 - (yy + rng.random(n)) / shapes.S
    return torch.tensor(np.stack([x, y], 1), dtype=torch.float32)


@torch.no_grad()
def sample(net, n, steps=24):
    x = torch.randn(n, 2) * NOISE
    for k in range(steps):
        t = torch.full((n, 1), k / steps)
        v = net(x, t)
        x = x + (v + net(x + v / steps, t + 1 / steps)) / 2 / steps
    return x


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("shape", choices=shapes.NAMES)
    ap.add_argument("--font", default=str(HERE / "MonaSans.ttf"))
    ap.add_argument("--image", default=str(HERE.parent / "images/simpsons.jpg"))
    ap.add_argument("--minutes", type=float, default=4)
    ap.add_argument("--high", type=float, default=10.0)
    ap.add_argument("--threads", type=int, default=2)
    args = ap.parse_args()

    torch.set_num_threads(args.threads)
    torch.manual_seed(7)
    data = load_points(shapes.build(args.shape, args.font, args.image), np.random.default_rng(3))
    net, ema = Velocity(args.high), Velocity(args.high)
    ema.load_state_dict(net.state_dict())
    opt = torch.optim.Adam(net.parameters())
    n, i, start = 4096, 0, time.time()
    while (done := (time.time() - start) / (args.minutes * 60)) < 1:
        opt.param_groups[0]["lr"] = 3e-3 * (0.5 + 0.5 * math.cos(math.pi * done)) + 1e-5
        x0, x1 = match(torch.randn(n, 2) * NOISE, data[torch.randint(0, len(data), (n,))])
        t = 1 - (1 - torch.rand(n, 1)) ** 2  # spend more effort close to the data
        loss = F.mse_loss(net((1 - t) * x0 + t * x1, t), x1 - x0)
        opt.zero_grad()
        loss.backward()
        opt.step()
        i += 1
        with torch.no_grad():
            for e, p in zip(ema.parameters(), net.parameters()):
                e.lerp_(p, 0.003 if i > 1000 else 0.05)

    out = HERE / "weights"
    out.mkdir(exist_ok=True)
    state = ema.state_dict()
    order = ["B", "a.weight", "a.bias", "b.weight", "b.bias", "c.weight", "c.bias", "o.weight", "o.bias"]
    np.concatenate([state[k].numpy().ravel() for k in order]).astype("<f2").tofile(out / f"{args.shape}.bin")
    # Points for browsers that cannot run the network
    (sample(ema, 6000).clamp(-1.99, 1.99).numpy() * 16384).astype("<i2").tofile(out / f"{args.shape}.points.bin")
    print(args.shape, "steps", i, "loss", round(loss.item(), 4))


if __name__ == "__main__":
    main()
