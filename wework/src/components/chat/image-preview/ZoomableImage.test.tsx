import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it } from 'vitest'
import { ZoomableImage } from './ZoomableImage'

it('keeps the point under the cursor fixed across wheel events and supports bounded zoom and panning', async () => {
  render(<ZoomableImage src="image.png" alt="Sample" controls={null} imageTestId="image" />)
  const image = screen.getByRole('img')
  const viewport = screen.getByTestId('attachment-image-viewport')
  Object.defineProperties(image, { naturalWidth: { value: 800 }, naturalHeight: { value: 600 } })
  image.getBoundingClientRect = () =>
    new DOMRect(
      -viewport.scrollLeft,
      -viewport.scrollTop,
      parseFloat(image.style.width),
      parseFloat(image.style.height)
    )
  fireEvent.load(image)
  const wheel = (deltaY: number) => fireEvent.wheel(image, { deltaY, clientX: 200, clientY: 150 })
  wheel(-100)
  wheel(-100)
  await waitFor(() => expect(parseFloat(image.style.width)).toBeGreaterThan(1000))
  expect(viewport.scrollLeft + 200).toBeCloseTo(parseFloat(image.style.width) / 4)
  expect(viewport.scrollTop + 150).toBeCloseTo(parseFloat(image.style.height) / 4)
  for (let i = 0; i < 10; i++) wheel(-200)
  await waitFor(() => expect(image.style.width).toBe('3200px'))
  image.setPointerCapture = () => {}
  const pointer = (type: string, clientX: number) => {
    const event = new MouseEvent(type, { bubbles: true, clientX })
    Object.defineProperties(event, { pointerId: { value: 1 }, isPrimary: { value: true } })
    fireEvent(image, event)
  }
  const left = viewport.scrollLeft
  pointer('pointerdown', 200)
  pointer('pointermove', 150)
  expect(viewport.scrollLeft).toBeCloseTo(left + 50)
  pointer('lostpointercapture', 150)
  pointer('pointermove', 120)
  expect(viewport.scrollLeft).toBeCloseTo(left + 50)
  for (let i = 0; i < 20; i++) wheel(200)
  await waitFor(() => expect(image.style.width).toBe('80px'))
})

it('dismisses only a click that also started on the backdrop', () => {
  let dismissals = 0
  render(
    <ZoomableImage
      src="image.png"
      alt="Sample"
      controls={null}
      imageTestId="image"
      onBackdropClick={() => dismissals++}
    />
  )
  const viewport = screen.getByTestId('attachment-image-viewport')
  // A press and release on different elements can target their common ancestor.
  fireEvent.pointerDown(screen.getByRole('img'))
  fireEvent.pointerUp(viewport)
  fireEvent.click(viewport)
  expect(dismissals).toBe(0)

  fireEvent.pointerDown(viewport)
  fireEvent.pointerUp(viewport)
  fireEvent.click(viewport)
  expect(dismissals).toBe(1)
})
